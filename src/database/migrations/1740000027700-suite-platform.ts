import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Platform desks: sites, heatmaps, A/B tests, short links, custom domains,
 * password vault, intranet, notebook, sheets, voice settings, assist sharing,
 * and branching journey conditions.
 */
export class SuitePlatform1740000027700 implements MigrationInterface {
  name = 'SuitePlatform1740000027700';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE crm_sites (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        slug text NOT NULL,
        published boolean NOT NULL DEFAULT false,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX crm_sites_slug_idx ON crm_sites (workspace_id, lower(slug)) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE crm_site_pages (
        id uuid PRIMARY KEY,
        site_id uuid NOT NULL REFERENCES crm_sites(id) ON DELETE CASCADE,
        title text NOT NULL,
        path text NOT NULL,
        body text NOT NULL,
        position integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE UNIQUE INDEX crm_site_pages_path_idx ON crm_site_pages (site_id, lower(path))`);

    await q(`
      CREATE TABLE crm_page_heat (
        id uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        page_id uuid NOT NULL REFERENCES crm_landing_pages(id) ON DELETE CASCADE,
        x integer NOT NULL,
        y integer NOT NULL,
        viewport_w integer NOT NULL,
        viewport_h integer NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await q(`CREATE INDEX crm_page_heat_page_idx ON crm_page_heat (page_id, created_at DESC)`);

    await q(`
      CREATE TABLE crm_ab_tests (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        landing_slug text NOT NULL,
        variant_a_headline text NOT NULL,
        variant_a_body text NOT NULL,
        variant_b_headline text NOT NULL,
        variant_b_body text NOT NULL,
        status text NOT NULL DEFAULT 'draft',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz,
        CONSTRAINT crm_ab_tests_status_check CHECK (status IN ('draft','live','closed'))
      )
    `);
    await q(`CREATE INDEX crm_ab_tests_ws_idx ON crm_ab_tests (workspace_id) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE crm_ab_impressions (
        id uuid PRIMARY KEY,
        test_id uuid NOT NULL REFERENCES crm_ab_tests(id) ON DELETE CASCADE,
        variant text NOT NULL,
        visitor_key text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT crm_ab_impressions_variant_check CHECK (variant IN ('a','b'))
      )
    `);
    await q(`CREATE UNIQUE INDEX crm_ab_impressions_visitor_idx ON crm_ab_impressions (test_id, visitor_key)`);

    await q(`
      CREATE TABLE crm_short_links (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        code text NOT NULL,
        label text NOT NULL,
        target_url text NOT NULL,
        clicks integer NOT NULL DEFAULT 0,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX crm_short_links_code_idx ON crm_short_links (lower(code)) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE crm_domains (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        hostname text NOT NULL,
        target_path text NOT NULL,
        status text NOT NULL DEFAULT 'pending',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz,
        CONSTRAINT crm_domains_status_check CHECK (status IN ('pending','verified','failed'))
      )
    `);
    await q(`CREATE UNIQUE INDEX crm_domains_host_idx ON crm_domains (lower(hostname)) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE core_vault_items (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        username text,
        url text,
        secret_blob text NOT NULL,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`CREATE INDEX core_vault_items_ws_idx ON core_vault_items (workspace_id) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE wrk_intranet_posts (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        title text NOT NULL,
        body text NOT NULL,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE wrk_intranet_comments (
        id uuid PRIMARY KEY,
        post_id uuid NOT NULL REFERENCES wrk_intranet_posts(id) ON DELETE CASCADE,
        body text NOT NULL,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE wrk_notebooks (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE wrk_notes (
        id uuid PRIMARY KEY,
        notebook_id uuid NOT NULL REFERENCES wrk_notebooks(id) ON DELETE CASCADE,
        title text NOT NULL,
        body text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE wrk_sheets (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE wrk_sheet_cells (
        id uuid PRIMARY KEY,
        sheet_id uuid NOT NULL REFERENCES wrk_sheets(id) ON DELETE CASCADE,
        row_index integer NOT NULL,
        col_index integer NOT NULL,
        value text NOT NULL DEFAULT '',
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT wrk_sheet_cells_pos_check CHECK (row_index BETWEEN 0 AND 199 AND col_index BETWEEN 0 AND 25)
      )
    `);
    await q(`CREATE UNIQUE INDEX wrk_sheet_cells_pos_idx ON wrk_sheet_cells (sheet_id, row_index, col_index)`);

    await q(`
      CREATE TABLE svc_voice_settings (
        workspace_id uuid PRIMARY KEY REFERENCES core_workspaces(id),
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        caller_id text,
        sip_uri text,
        click_to_call boolean NOT NULL DEFAULT true,
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`ALTER TABLE svc_assist_sessions ADD COLUMN IF NOT EXISTS sharing boolean NOT NULL DEFAULT false`);
    await q(`ALTER TABLE crm_journey_steps ADD COLUMN IF NOT EXISTS branch_contains text`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            crm_sites, crm_site_pages, crm_page_heat, crm_ab_tests, crm_ab_impressions,
            crm_short_links, crm_domains, core_vault_items,
            wrk_intranet_posts, wrk_intranet_comments, wrk_notebooks, wrk_notes,
            wrk_sheets, wrk_sheet_cells, svc_voice_settings
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`ALTER TABLE crm_journey_steps DROP COLUMN IF EXISTS branch_contains`);
    await q(`ALTER TABLE svc_assist_sessions DROP COLUMN IF EXISTS sharing`);
    await q(`DROP TABLE IF EXISTS svc_voice_settings`);
    await q(`DROP TABLE IF EXISTS wrk_sheet_cells`);
    await q(`DROP TABLE IF EXISTS wrk_sheets`);
    await q(`DROP TABLE IF EXISTS wrk_notes`);
    await q(`DROP TABLE IF EXISTS wrk_notebooks`);
    await q(`DROP TABLE IF EXISTS wrk_intranet_comments`);
    await q(`DROP TABLE IF EXISTS wrk_intranet_posts`);
    await q(`DROP TABLE IF EXISTS core_vault_items`);
    await q(`DROP TABLE IF EXISTS crm_domains`);
    await q(`DROP TABLE IF EXISTS crm_short_links`);
    await q(`DROP TABLE IF EXISTS crm_ab_impressions`);
    await q(`DROP TABLE IF EXISTS crm_ab_tests`);
    await q(`DROP TABLE IF EXISTS crm_page_heat`);
    await q(`DROP TABLE IF EXISTS crm_site_pages`);
    await q(`DROP TABLE IF EXISTS crm_sites`);
  }
}
