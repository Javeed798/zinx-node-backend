import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Growth desks: loyalty, listings, bio pages, community, route plans,
 * checkout pages, practice clients, and presentations.
 */
export class SuiteGrowth1740000027800 implements MigrationInterface {
  name = 'SuiteGrowth1740000027800';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE crm_loyalty_programs (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        points_per_currency numeric(12,2) NOT NULL DEFAULT 1,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`
      CREATE TABLE crm_loyalty_members (
        id uuid PRIMARY KEY,
        program_id uuid NOT NULL REFERENCES crm_loyalty_programs(id) ON DELETE CASCADE,
        name text NOT NULL,
        email text NOT NULL,
        points integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE UNIQUE INDEX crm_loyalty_members_email_idx ON crm_loyalty_members (program_id, lower(email))`);

    await q(`
      CREATE TABLE crm_listings (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        slug text NOT NULL,
        address text NOT NULL,
        phone text,
        hours text,
        published boolean NOT NULL DEFAULT false,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX crm_listings_slug_idx ON crm_listings (workspace_id, lower(slug)) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE crm_bio_pages (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        title text NOT NULL,
        slug text NOT NULL,
        headline text NOT NULL,
        published boolean NOT NULL DEFAULT false,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX crm_bio_pages_slug_idx ON crm_bio_pages (workspace_id, lower(slug)) WHERE deleted_at IS NULL`);
    await q(`
      CREATE TABLE crm_bio_links (
        id uuid PRIMARY KEY,
        page_id uuid NOT NULL REFERENCES crm_bio_pages(id) ON DELETE CASCADE,
        label text NOT NULL,
        href text NOT NULL,
        position integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE wrk_community_spaces (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        description text,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`
      CREATE TABLE wrk_community_threads (
        id uuid PRIMARY KEY,
        space_id uuid NOT NULL REFERENCES wrk_community_spaces(id) ON DELETE CASCADE,
        title text NOT NULL,
        body text NOT NULL,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`
      CREATE TABLE wrk_community_replies (
        id uuid PRIMARY KEY,
        thread_id uuid NOT NULL REFERENCES wrk_community_threads(id) ON DELETE CASCADE,
        body text NOT NULL,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE sls_route_plans (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        visit_on date NOT NULL,
        status text NOT NULL DEFAULT 'planned',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`
      CREATE TABLE sls_route_stops (
        id uuid PRIMARY KEY,
        plan_id uuid NOT NULL REFERENCES sls_route_plans(id) ON DELETE CASCADE,
        name text NOT NULL,
        address text NOT NULL,
        position integer NOT NULL DEFAULT 0,
        visited boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE fin_checkout_pages (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        slug text NOT NULL,
        amount numeric(14,2) NOT NULL,
        currency text NOT NULL DEFAULT 'INR',
        published boolean NOT NULL DEFAULT false,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX fin_checkout_pages_slug_idx ON fin_checkout_pages (workspace_id, lower(slug)) WHERE deleted_at IS NULL`);
    await q(`
      CREATE TABLE fin_checkout_payments (
        id uuid PRIMARY KEY,
        page_id uuid NOT NULL REFERENCES fin_checkout_pages(id) ON DELETE CASCADE,
        payer_name text NOT NULL,
        payer_email text NOT NULL,
        amount numeric(14,2) NOT NULL,
        status text NOT NULL DEFAULT 'recorded',
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE fin_practice_clients (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        email text,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`
      CREATE TABLE fin_practice_engagements (
        id uuid PRIMARY KEY,
        client_id uuid NOT NULL REFERENCES fin_practice_clients(id) ON DELETE CASCADE,
        name text NOT NULL,
        status text NOT NULL DEFAULT 'open',
        hours numeric(10,2) NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE wrk_decks (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`
      CREATE TABLE wrk_deck_slides (
        id uuid PRIMARY KEY,
        deck_id uuid NOT NULL REFERENCES wrk_decks(id) ON DELETE CASCADE,
        title text NOT NULL,
        body text NOT NULL,
        position integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            crm_loyalty_programs, crm_loyalty_members, crm_listings,
            crm_bio_pages, crm_bio_links, wrk_community_spaces, wrk_community_threads,
            wrk_community_replies, sls_route_plans, sls_route_stops,
            fin_checkout_pages, fin_checkout_payments, fin_practice_clients,
            fin_practice_engagements, wrk_decks, wrk_deck_slides
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS wrk_deck_slides`);
    await q(`DROP TABLE IF EXISTS wrk_decks`);
    await q(`DROP TABLE IF EXISTS fin_practice_engagements`);
    await q(`DROP TABLE IF EXISTS fin_practice_clients`);
    await q(`DROP TABLE IF EXISTS fin_checkout_payments`);
    await q(`DROP TABLE IF EXISTS fin_checkout_pages`);
    await q(`DROP TABLE IF EXISTS sls_route_stops`);
    await q(`DROP TABLE IF EXISTS sls_route_plans`);
    await q(`DROP TABLE IF EXISTS wrk_community_replies`);
    await q(`DROP TABLE IF EXISTS wrk_community_threads`);
    await q(`DROP TABLE IF EXISTS wrk_community_spaces`);
    await q(`DROP TABLE IF EXISTS crm_bio_links`);
    await q(`DROP TABLE IF EXISTS crm_bio_pages`);
    await q(`DROP TABLE IF EXISTS crm_listings`);
    await q(`DROP TABLE IF EXISTS crm_loyalty_members`);
    await q(`DROP TABLE IF EXISTS crm_loyalty_programs`);
  }
}
