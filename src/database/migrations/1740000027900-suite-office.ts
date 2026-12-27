import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Office desks: writer, wiki, shared inbox, to-do lists, business cards,
 * visitors, in-app guides, and bug tracking.
 */
export class SuiteOffice1740000027900 implements MigrationInterface {
  name = 'SuiteOffice1740000027900';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`
      CREATE TABLE wrk_writer_docs (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        title text NOT NULL,
        body text NOT NULL DEFAULT '',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE wrk_wiki_spaces (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        slug text NOT NULL,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX wrk_wiki_spaces_slug_idx ON wrk_wiki_spaces (workspace_id, slug) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE wrk_wiki_pages (
        id uuid PRIMARY KEY,
        space_id uuid NOT NULL REFERENCES wrk_wiki_spaces(id) ON DELETE CASCADE,
        title text NOT NULL,
        slug text NOT NULL,
        body text NOT NULL DEFAULT '',
        published boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX wrk_wiki_pages_slug_idx ON wrk_wiki_pages (space_id, slug) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE wrk_shared_inboxes (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        address text NOT NULL,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE wrk_shared_messages (
        id uuid PRIMARY KEY,
        inbox_id uuid NOT NULL REFERENCES wrk_shared_inboxes(id) ON DELETE CASCADE,
        from_name text NOT NULL,
        from_email text NOT NULL,
        subject text NOT NULL,
        body text NOT NULL,
        status text NOT NULL DEFAULT 'open',
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT wrk_shared_messages_status_check CHECK (status IN ('open','assigned','closed'))
      )
    `);

    await q(`
      CREATE TABLE wrk_todo_lists (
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
      CREATE TABLE wrk_todo_items (
        id uuid PRIMARY KEY,
        list_id uuid NOT NULL REFERENCES wrk_todo_lists(id) ON DELETE CASCADE,
        title text NOT NULL,
        done boolean NOT NULL DEFAULT false,
        due_on date,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE crm_cards (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        slug text NOT NULL,
        title text NOT NULL,
        company text,
        email text,
        phone text,
        published boolean NOT NULL DEFAULT false,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);
    await q(`CREATE UNIQUE INDEX crm_cards_slug_idx ON crm_cards (workspace_id, slug) WHERE deleted_at IS NULL`);

    await q(`
      CREATE TABLE peo_visitors (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        company text,
        host_name text NOT NULL,
        purpose text,
        checked_in_at timestamptz NOT NULL DEFAULT now(),
        checked_out_at timestamptz,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE wrk_guides (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        name text NOT NULL,
        body text NOT NULL DEFAULT '',
        published boolean NOT NULL DEFAULT false,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz
      )
    `);

    await q(`
      CREATE TABLE wrk_guide_steps (
        id uuid PRIMARY KEY,
        guide_id uuid NOT NULL REFERENCES wrk_guides(id) ON DELETE CASCADE,
        title text NOT NULL,
        body text NOT NULL,
        position integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    await q(`
      CREATE TABLE wrk_bugs (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        title text NOT NULL,
        body text NOT NULL,
        severity text NOT NULL DEFAULT 'medium',
        status text NOT NULL DEFAULT 'open',
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz,
        CONSTRAINT wrk_bugs_severity_check CHECK (severity IN ('low','medium','high','critical')),
        CONSTRAINT wrk_bugs_status_check CHECK (status IN ('open','in_progress','resolved','closed'))
      )
    `);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON
            wrk_writer_docs, wrk_wiki_spaces, wrk_wiki_pages, wrk_shared_inboxes, wrk_shared_messages,
            wrk_todo_lists, wrk_todo_items, crm_cards, peo_visitors, wrk_guides, wrk_guide_steps, wrk_bugs
          TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS wrk_bugs`);
    await q(`DROP TABLE IF EXISTS wrk_guide_steps`);
    await q(`DROP TABLE IF EXISTS wrk_guides`);
    await q(`DROP TABLE IF EXISTS peo_visitors`);
    await q(`DROP TABLE IF EXISTS crm_cards`);
    await q(`DROP TABLE IF EXISTS wrk_todo_items`);
    await q(`DROP TABLE IF EXISTS wrk_todo_lists`);
    await q(`DROP TABLE IF EXISTS wrk_shared_messages`);
    await q(`DROP TABLE IF EXISTS wrk_shared_inboxes`);
    await q(`DROP TABLE IF EXISTS wrk_wiki_pages`);
    await q(`DROP TABLE IF EXISTS wrk_wiki_spaces`);
    await q(`DROP TABLE IF EXISTS wrk_writer_docs`);
  }
}
