import type { MigrationInterface, QueryRunner } from 'typeorm';

export class DocEditor1740000009100 implements MigrationInterface {
  name = 'DocEditor1740000009100';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE doc_documents
        ADD COLUMN content jsonb,
        ADD COLUMN status text NOT NULL DEFAULT 'draft',
        ADD COLUMN properties jsonb NOT NULL DEFAULT '[]'::jsonb,
        ADD COLUMN icon text,
        ADD COLUMN cover_asset_id uuid
    `);
    await queryRunner.query(`
      ALTER TABLE doc_documents
        ADD CONSTRAINT doc_documents_status_check CHECK (status IN ('draft', 'published'))
    `);

    await queryRunner.query(`
      CREATE TABLE doc_assets (
        id             uuid PRIMARY KEY,
        workspace_id   uuid NOT NULL REFERENCES core_workspaces(id),
        document_id    uuid REFERENCES doc_documents(id),
        storage_key    text NOT NULL,
        mime           text NOT NULL,
        bytes          integer NOT NULL,
        original_name  text NOT NULL,
        created_by     uuid NOT NULL REFERENCES core_users(id),
        created_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT doc_assets_bytes_check CHECK (bytes >= 0)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX doc_assets_workspace_idx ON doc_assets (workspace_id, created_at DESC)
    `);
    await queryRunner.query(`
      ALTER TABLE doc_documents
        ADD CONSTRAINT doc_documents_cover_asset_fk
        FOREIGN KEY (cover_asset_id) REFERENCES doc_assets(id)
    `);

    await queryRunner.query(`
      CREATE TABLE doc_comments (
        id            uuid PRIMARY KEY,
        workspace_id  uuid NOT NULL REFERENCES core_workspaces(id),
        document_id   uuid NOT NULL REFERENCES doc_documents(id),
        body          text NOT NULL,
        created_by    uuid NOT NULL REFERENCES core_users(id),
        created_at    timestamptz NOT NULL DEFAULT now(),
        deleted_at    timestamptz
      )
    `);
    await queryRunner.query(`
      CREATE INDEX doc_comments_document_idx ON doc_comments (document_id, created_at) WHERE deleted_at IS NULL
    `);

    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON doc_assets TO zinx_app`);
    await queryRunner.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON doc_comments TO zinx_app`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS doc_comments`);
    await queryRunner.query(`ALTER TABLE doc_documents DROP CONSTRAINT IF EXISTS doc_documents_cover_asset_fk`);
    await queryRunner.query(`DROP TABLE IF EXISTS doc_assets`);
    await queryRunner.query(`ALTER TABLE doc_documents DROP CONSTRAINT IF EXISTS doc_documents_status_check`);
    await queryRunner.query(`
      ALTER TABLE doc_documents
        DROP COLUMN IF EXISTS content,
        DROP COLUMN IF EXISTS status,
        DROP COLUMN IF EXISTS properties,
        DROP COLUMN IF EXISTS icon,
        DROP COLUMN IF EXISTS cover_asset_id
    `);
  }
}
