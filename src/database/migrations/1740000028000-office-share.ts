import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Office library: sales documents, collateral, and public share links
 * for writer documents and presentations.
 */
export class OfficeShare1740000028000 implements MigrationInterface {
  name = 'OfficeShare1740000028000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);

    await q(`ALTER TABLE wrk_writer_docs ADD COLUMN slug text`);
    await q(`ALTER TABLE wrk_writer_docs ADD COLUMN published boolean NOT NULL DEFAULT false`);
    await q(`CREATE UNIQUE INDEX wrk_writer_docs_slug_idx ON wrk_writer_docs (workspace_id, slug) WHERE deleted_at IS NULL AND slug IS NOT NULL`);

    await q(`ALTER TABLE wrk_decks ADD COLUMN slug text`);
    await q(`ALTER TABLE wrk_decks ADD COLUMN published boolean NOT NULL DEFAULT false`);
    await q(`CREATE UNIQUE INDEX wrk_decks_slug_idx ON wrk_decks (workspace_id, slug) WHERE deleted_at IS NULL AND slug IS NOT NULL`);

    await q(`
      CREATE TABLE wrk_office_items (
        id uuid PRIMARY KEY,
        organization_id uuid NOT NULL REFERENCES core_organizations(id),
        workspace_id uuid NOT NULL REFERENCES core_workspaces(id),
        kind text NOT NULL,
        title text NOT NULL,
        slug text NOT NULL,
        body text NOT NULL DEFAULT '',
        audience text,
        published boolean NOT NULL DEFAULT false,
        created_by uuid REFERENCES core_users(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        deleted_at timestamptz,
        CONSTRAINT wrk_office_items_kind_check CHECK (kind IN ('sales_document','collateral'))
      )
    `);
    await q(`CREATE UNIQUE INDEX wrk_office_items_slug_idx ON wrk_office_items (workspace_id, slug) WHERE deleted_at IS NULL`);

    await q(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zinx_app') THEN
          GRANT SELECT, INSERT, UPDATE, DELETE ON wrk_office_items TO zinx_app;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE IF EXISTS wrk_office_items`);
    await q(`DROP INDEX IF EXISTS wrk_decks_slug_idx`);
    await q(`ALTER TABLE wrk_decks DROP COLUMN IF EXISTS published`);
    await q(`ALTER TABLE wrk_decks DROP COLUMN IF EXISTS slug`);
    await q(`DROP INDEX IF EXISTS wrk_writer_docs_slug_idx`);
    await q(`ALTER TABLE wrk_writer_docs DROP COLUMN IF EXISTS published`);
    await q(`ALTER TABLE wrk_writer_docs DROP COLUMN IF EXISTS slug`);
  }
}
